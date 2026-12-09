@preconcurrency import CoreBluetooth
import Foundation

/// A charm in set-up, as Bluetooth sees it: it advertises protocomm's service as PROV_eve_<last MAC bytes>.
public struct NearbyCharm: Identifiable, Hashable, Sendable {
    public let id: UUID
    public let name: String
    public let rssi: Int

    public init(id: UUID, name: String, rssi: Int) { self.id = id; self.name = name; self.rssi = rssi }
}

/// The charms near this Mac, and the connection to one. protocomm's BLE transport names each endpoint by a
/// characteristic: the service's UUID with its third and fourth bytes replaced (prov-session ff51, ...).
public final class CharmRadio: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate, @unchecked Sendable {
    public static let service = CBUUID(string: "021a9004-0382-4aea-bff4-6b3f1c5adfb4")
    static let endpoints: [String: String] = ["prov-session": "ff51", "proto-ver": "ff53", "eve-hub": "ff54", "eve-scan": "ff55", "eve-wifi": "ff56"]
    static func characteristic(_ endpoint: String) -> CBUUID? {
        endpoints[endpoint].map { CBUUID(string: "021a\($0)-0382-4aea-bff4-6b3f1c5adfb4") }
    }

    private let queue = DispatchQueue(label: "eve.charm-radio")
    private var central: CBCentralManager!
    private var found: [UUID: CBPeripheral] = [:]
    private var onFound: ((NearbyCharm) -> Void)?
    private var ready: CheckedContinuation<Void, Error>?
    private var linked: CheckedContinuation<Void, Error>?
    private var step: CheckedContinuation<Data, Error>?
    private var stepUUID: CBUUID?
    private var stepWrite = true
    private var stepNumber = 0
    private var linkNumber = 0
    private var peripheral: CBPeripheral?
    private var characteristics: [CBUUID: CBCharacteristic] = [:]

    public override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: queue)
    }

    /// Waits for Bluetooth, then reports each charm in set-up as it is heard.
    public func scan(_ report: @escaping (NearbyCharm) -> Void) async throws {
        try await poweredOn()
        queue.async {
            self.onFound = report
            self.central.scanForPeripherals(withServices: [Self.service], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        }
    }

    public func stopScan() { queue.async { self.central.stopScan(); self.onFound = nil } }

    /// Connects to a charm that was heard and finds its endpoints; requests then go through `request`.
    public func connect(_ charm: NearbyCharm) async throws -> SetupTransport {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            queue.async {
                guard self.linked == nil, let peripheral = self.found[charm.id] else { return done.resume(throwing: SetupError.broken("that charm is out of range")) }
                self.central.stopScan()
                self.linked = done
                self.linkNumber += 1
                let number = self.linkNumber
                self.peripheral = peripheral
                peripheral.delegate = self
                self.central.connect(peripheral)
                // CoreBluetooth waits for a peripheral forever: a charm gone quiet is given 15 s.
                self.queue.asyncAfter(deadline: .now() + 15) {
                    guard self.linkNumber == number, self.linked != nil else { return }   // this attempt, still waiting
                    self.central.cancelPeripheralConnection(peripheral)
                    self.finish(SetupError.broken("the charm did not answer: is it still showing its code?"))
                }
            }
        }
        return Link(radio: self)
    }

    /// Ends the link; anything waiting on it fails rather than waiting forever.
    public func disconnect() {
        queue.async {
            if let peripheral = self.peripheral { self.central.cancelPeripheralConnection(peripheral) }
            self.peripheral = nil
            self.characteristics = [:]
            self.finish(SetupError.broken("disconnected"))
        }
    }

    final class Link: SetupTransport {
        let radio: CharmRadio
        init(radio: CharmRadio) { self.radio = radio }
        func request(_ endpoint: String, _ data: Data) async throws -> Data { try await radio.request(endpoint, data) }
    }

    /// protocomm answers a write by the value it then reads back.
    func request(_ endpoint: String, _ data: Data) async throws -> Data {
        guard let uuid = Self.characteristic(endpoint) else { throw SetupError.broken("no endpoint \(endpoint)") }
        for write in [true, false] {
            let answer = try await withCheckedThrowingContinuation { (done: CheckedContinuation<Data, Error>) in
                queue.async {
                    guard self.step == nil, let peripheral = self.peripheral, let characteristic = self.characteristics[uuid] else { return done.resume(throwing: SetupError.broken("not connected")) }
                    self.step = done
                    self.stepUUID = uuid
                    self.stepWrite = write
                    self.stepNumber += 1
                    if write { peripheral.writeValue(data, for: characteristic, type: .withResponse) } else { peripheral.readValue(for: characteristic) }
                    let number = self.stepNumber   // this request, still waiting after 10 s, has failed
                    self.queue.asyncAfter(deadline: .now() + 10) { [weak self] in
                        guard let self, self.stepNumber == number, self.step != nil else { return }
                        self.step?.resume(throwing: SetupError.broken("the charm stopped answering"))
                        self.step = nil
                    }
                }
            }
            if !write { return answer }
        }
        return Data()
    }

    private func poweredOn() async throws {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            queue.async {
                if let problem = Self.problem(self.central.state) { return done.resume(throwing: problem) }
                if self.central.state == .poweredOn { return done.resume() }
                self.ready?.resume(throwing: SetupError.broken("Bluetooth was asked twice"))
                self.ready = done
            }
        }
    }

    static func problem(_ state: CBManagerState) -> SetupError? {
        switch state {
        case .unauthorized: return .broken("eve may not use Bluetooth: allow it in System Settings, Privacy & Security, Bluetooth")
        case .poweredOff: return .broken("Bluetooth is off: turn it on in Control Center")
        case .unsupported: return .broken("this Mac has no Bluetooth eve can use")
        default: return nil
        }
    }

    private func finish(_ error: Error) {
        linked?.resume(throwing: error); linked = nil
        step?.resume(throwing: error); step = nil
    }

    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if let problem = Self.problem(central.state) { ready?.resume(throwing: problem); ready = nil; finish(problem) }
        else if central.state == .poweredOn { ready?.resume(); ready = nil }
    }

    public func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name ?? "eve charm"
        found[peripheral.identifier] = peripheral
        onFound?(NearbyCharm(id: peripheral.identifier, name: name, rssi: RSSI.intValue))
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        peripheral.discoverServices([Self.service])
    }

    public func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        finish(SetupError.broken("could not connect: \(error?.localizedDescription ?? "no reason given")"))
    }

    public func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        guard peripheral.identifier == self.peripheral?.identifier else { return }   // an earlier link's ending
        self.peripheral = nil
        characteristics = [:]
        finish(SetupError.broken("the charm went out of range or ended set-up"))
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let service = peripheral.services?.first(where: { $0.uuid == Self.service }) else { return finish(SetupError.broken("not an eve charm in set-up")) }
        peripheral.discoverCharacteristics(Self.endpoints.keys.compactMap(Self.characteristic), for: service)
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        for characteristic in service.characteristics ?? [] { characteristics[characteristic.uuid] = characteristic }
        guard let session = Self.characteristic("prov-session"), characteristics[session] != nil else { return finish(SetupError.broken("the charm has no set-up session")) }
        linked?.resume(); linked = nil
    }

    public func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard characteristic.uuid == stepUUID, stepWrite else { return }
        if let error { step?.resume(throwing: SetupError.refused(error.localizedDescription)) } else { step?.resume(returning: Data()) }
        step = nil
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard characteristic.uuid == stepUUID, !stepWrite else { return }
        if let error { step?.resume(throwing: SetupError.refused(error.localizedDescription)) } else { step?.resume(returning: characteristic.value ?? Data()) }
        step = nil
    }
}

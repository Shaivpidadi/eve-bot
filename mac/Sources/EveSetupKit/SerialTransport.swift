import Darwin
import Foundation

/// Set-up requests over the charm's USB QA console (`prov <endpoint> <base64>`), the same protocomm
/// handlers BLE reaches: how the protocol is tested on a real board without Bluetooth permission.
public final class SerialTransport: SetupTransport {
    private let fd: Int32
    private var pending = Data()
    /// Every line the board prints, its log included, for debugging.
    public var echo: ((String) -> Void)?

    public init(path: String) throws {
        fd = Darwin.open(path, O_RDWR | O_NOCTTY | O_NONBLOCK)
        guard fd >= 0 else { throw SetupError.broken("cannot open \(path)") }
        var options = termios()
        tcgetattr(fd, &options)
        cfmakeraw(&options)
        cfsetspeed(&options, speed_t(B115200))
        options.c_cflag |= tcflag_t(CLOCAL | CREAD)
        tcsetattr(fd, TCSANOW, &options)
    }

    deinit { Darwin.close(fd) }

    public func request(_ endpoint: String, _ data: Data) async throws -> Data {
        try write(Array("prov \(endpoint) \(data.base64EncodedString())\n".utf8))
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline {
            guard let answer = try readLine(until: deadline) else { break }
            echo?(answer)
            guard answer.hasPrefix("QA ") else { continue }   // the board's own log runs through the same port
            if answer.hasPrefix("QA b64 "), let decoded = Data(base64Encoded: String(answer.dropFirst(7))) {
                return decoded.count == 1 && decoded.first == 0 ? Data() : decoded
            }
            throw SetupError.refused(String(answer.dropFirst(3)))
        }
        throw SetupError.broken("no answer from the console")
    }

    /// All of it: the port is non-blocking, so a write may take only part, or none until there is room.
    private func write(_ bytes: [UInt8]) throws {
        var sent = 0
        while sent < bytes.count {
            let n = bytes[sent...].withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
            if n > 0 { sent += n; continue }
            guard n < 0, errno == EAGAIN || errno == EINTR else { throw SetupError.broken("the console stopped taking data") }
            var poller = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
            _ = poll(&poller, 1, 200)
        }
    }

    private func readLine(until deadline: Date) throws -> String? {
        var buffer = [UInt8](repeating: 0, count: 2048)
        while Date() < deadline {
            if let newline = pending.firstIndex(of: 0x0A) {
                let line = pending[pending.startIndex..<newline]
                pending.removeSubrange(pending.startIndex...newline)
                return String(decoding: line, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            var poller = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            guard poll(&poller, 1, 200) > 0 else { continue }
            let n = Darwin.read(fd, &buffer, buffer.count)
            if n > 0 { pending.append(contentsOf: buffer[0..<n]) }
        }
        return nil
    }
}

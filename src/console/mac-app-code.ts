/** What eve's Mac app reads (mac/Sources/EveSetupKit/Hub.swift, HubLink.parse): where the hub is, and its client. */
export function macAppCode(url: string, id: string, secret: string): string {
  return `eve-hub:${btoa(JSON.stringify({ url, id, secret }))}`;
}

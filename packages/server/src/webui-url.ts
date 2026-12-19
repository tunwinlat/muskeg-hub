/**
 * Build the Web UI URL the startup log prints.
 *
 * The Web UI shares the RPC port, so the URL reflects the address the server
 * actually bound. A wildcard bind (0.0.0.0 / ::) is not a browsable host, so
 * it is printed as-is: the operator picks whichever address reaches the machine.
 */
export function formatWebuiUrl(protocol: 'ws' | 'wss', host: string, port: number): string {
  const scheme = protocol === 'wss' ? 'https' : 'http'
  // IPv6 literals need brackets in a URL authority; leave already-bracketed hosts alone.
  const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${scheme}://${authority}:${port}`
}

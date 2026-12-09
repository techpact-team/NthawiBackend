import { BlockList, isIP } from 'node:net'

/** Express walks from the socket towards the client. Only Caddy may supply one hop. */
export function trustedProxy(configured?: string) {
  const trusted = new BlockList()
  if (configured?.trim()) {
    for (const item of configured.split(',')) {
      const address = item.trim()
      const family = isIP(address)
      if (!family) throw new Error('TRUSTED_PROXY_IPS requires exact, comma-separated IP addresses.')
      trusted.addAddress(address, family === 6 ? 'ipv6' : 'ipv4')
    }
  }
  return (address: string, hop: number) => {
    // Node may represent an IPv4 Docker peer as an IPv4-mapped IPv6 address.
    const normalized = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1] ?? address
    const family = isIP(normalized)
    return hop === 0 && family !== 0 && trusted.check(normalized, family === 6 ? 'ipv6' : 'ipv4')
  }
}

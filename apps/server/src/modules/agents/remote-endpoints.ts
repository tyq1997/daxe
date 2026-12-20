import { networkInterfaces } from 'node:os';

/**
 * TAN-11232：本地桌面端可被远端桥接直连的局域网 origin。
 * 只采集 RFC1918 私网 IPv4，过滤常见虚拟网卡/WSL/VPN 地址。
 */
export function collectLanOrigins(port: string | number): string[] {
  const preferredLan: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!list) continue;
    const isVirtual = /vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox|Loopback|Mihomo|Clash|Wintun|Tailscale|ZeroTier|WireGuard|VPN|TUN(?:$|[ _-])/i.test(name);
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      if (!isVirtual && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(info.address)) {
        preferredLan.push(`http://${info.address}:${port}`);
      }
    }
  }
  return [...new Set(preferredLan)];
}

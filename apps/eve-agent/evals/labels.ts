import type { LabCheck } from '../../web/src/app/api.ts';

/** The web's English names for a check (`check.*` in apps/web/src/app/i18n/en.ts), as they appear in Eve's context. */
export function checkLabel(c: LabCheck): string {
  switch (c.type) {
    case 'ping':
      return `${c.src} pings ${c.dst}${c.family === 'v6' ? ' (IPv6)' : ''}`;
    case 'ssh':
      return `SSH ${c.src} → ${c.dst} is ${c.expect === 'allow' ? 'allowed' : 'denied'}`;
    case 'wifi-associated':
      return `${c.client} joins Wi-Fi`;
    case 'dhcp-bound':
      return `${c.device} gets a DHCP lease`;
    case 'ospf-full':
      return `OSPF ${c.a} ↔ ${c.b} reach FULL`;
  }
}

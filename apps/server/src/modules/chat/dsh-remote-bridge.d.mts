export function seal(key: string, direction: 'request' | 'response', value: unknown): string;
export function openPacket(key: string, direction: 'request' | 'response', packet: string): unknown;

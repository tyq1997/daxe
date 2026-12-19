import { useEffect, useState } from 'react';
import { watchAgentRegistry } from '../lib/agent-registry-events.ts';

export function useAgentRegistryRevision(enabled = true): number {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (enabled) return watchAgentRegistry(() => setRevision((value) => value + 1));
  }, [enabled]);
  return revision;
}

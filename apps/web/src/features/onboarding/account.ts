import type { ApiClient } from '../../lib/api.ts';
import { ONBOARDING_STORAGE_KEY, type OnboardingState, type OnboardingStorage } from './steps.ts';

/** A verified account owns the progress, including across desktop preview ports. */
export async function loadAccountGuide(client: ApiClient, cache: OnboardingStorage) {
  const { userId, state } = await client.get<{ userId: string; state: OnboardingState | null }>('/api/auth/onboarding');
  const key = `${ONBOARDING_STORAGE_KEY}.${userId}`;
  let current = state;
  let pending = Promise.resolve();
  const persist = (value: OnboardingState) => {
    pending = pending.then(async () => {
      await client.post('/api/auth/onboarding', { userId, state: value });
    }).catch(() => { /* A newer local copy is retried on the next login. */ });
  };
  try {
    const cached = JSON.parse(cache.getItem(key) ?? 'null') as OnboardingState | null;
    if (cached?.updatedAt && (!current || cached.updatedAt > current.updatedAt)) {
      current = cached;
      persist(cached);
    }
  } catch { /* Storage can be unavailable in a private window. */ }
  const storage: OnboardingStorage = {
    getItem(name) {
      if (name === ONBOARDING_STORAGE_KEY) return current ? JSON.stringify(current) : null;
      return cache.getItem(name);
    },
    setItem(name, value) {
      if (name !== ONBOARDING_STORAGE_KEY) return cache.setItem(name, value);
      current = JSON.parse(value) as OnboardingState;
      persist(current);
      try { cache.setItem(key, value); } catch { /* Server storage is still available. */ }
    },
  };
  return { userId, storage, get state() { return current; } };
}

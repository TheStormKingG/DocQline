import '@testing-library/jest-dom';

// Node 22+ ships an experimental top-level `localStorage` that, when
// auto-activated without a configured file path (Node 25 does this), shadows
// jsdom's window.localStorage with a broken stub. Create a simple in-memory
// Storage implementation for both window and globalThis.

class MemoryStorage implements Storage {
  private store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  get length(): number {
    return this.store.size;
  }
}

if (typeof window !== 'undefined') {
  const storage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();

  // Set on window
  Object.defineProperty(window, 'localStorage', {
    get: () => storage,
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(window, 'sessionStorage', {
    get: () => sessionStorage,
    configurable: true,
    enumerable: true,
  });

  // Set on globalThis
  Object.defineProperty(globalThis, 'localStorage', {
    get: () => storage,
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(globalThis, 'sessionStorage', {
    get: () => sessionStorage,
    configurable: true,
    enumerable: true,
  });
}

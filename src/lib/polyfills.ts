// Runtime polyfills for older iOS Safari / WebKit browsers and WKWebView environments.
// Must be imported before any application or third-party modules in src/main.tsx.

(() => {
  if (typeof globalThis === 'undefined') return;

  // 1. Promise.withResolvers (ES2024 — Safari < 17.4)
  const PromiseCtor = Promise as PromiseConstructor & {
    withResolvers?: <T>() => {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  };
  if (typeof PromiseCtor.withResolvers !== 'function') {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true,
      writable: true,
      value: function withResolvers<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      },
    });
  }

  // 2. Object.hasOwn (ES2022 — Safari < 15.4)
  if (typeof Object.hasOwn !== 'function') {
    Object.defineProperty(Object, 'hasOwn', {
      configurable: true,
      writable: true,
      value: function hasOwn(target: object, key: PropertyKey): boolean {
        if (target === null || target === undefined) {
          throw new TypeError('Cannot convert undefined or null to object');
        }
        return Object.prototype.hasOwnProperty.call(Object(target), key);
      },
    });
  }

  // 3. Array.prototype.at & String.prototype.at (ES2022 — Safari < 15.4)
  if (typeof Array.prototype.at !== 'function') {
    Object.defineProperty(Array.prototype, 'at', {
      configurable: true,
      writable: true,
      value: function at<T>(this: T[], index: number): T | undefined {
        const len = this.length >>> 0;
        const rel = Math.trunc(Number(index) || 0);
        const k = rel >= 0 ? rel : len + rel;
        if (k < 0 || k >= len) return undefined;
        return this[k];
      },
    });
  }

  if (typeof String.prototype.at !== 'function') {
    Object.defineProperty(String.prototype, 'at', {
      configurable: true,
      writable: true,
      value: function at(this: string, index: number): string | undefined {
        const str = String(this);
        const rel = Math.trunc(Number(index) || 0);
        const k = rel >= 0 ? rel : str.length + rel;
        if (k < 0 || k >= str.length) return undefined;
        return str.charAt(k);
      },
    });
  }

  // 4. Array.prototype.findLast & findLastIndex (ES2023 — Safari < 15.4)
  const arrayProto = Array.prototype as Array<unknown> & {
    findLast?: <T>(
      this: T[],
      predicate: (value: T, index: number, obj: T[]) => boolean,
      thisArg?: unknown
    ) => T | undefined;
    findLastIndex?: <T>(
      this: T[],
      predicate: (value: T, index: number, obj: T[]) => boolean,
      thisArg?: unknown
    ) => number;
  };
  if (typeof arrayProto.findLast !== 'function') {
    Object.defineProperty(Array.prototype, 'findLast', {
      configurable: true,
      writable: true,
      value: function findLast<T>(
        this: T[],
        predicate: (value: T, index: number, obj: T[]) => boolean,
        thisArg?: unknown
      ): T | undefined {
        for (let i = this.length - 1; i >= 0; i--) {
          if (predicate.call(thisArg, this[i], i, this)) {
            return this[i];
          }
        }
        return undefined;
      },
    });
  }

  if (typeof arrayProto.findLastIndex !== 'function') {
    Object.defineProperty(Array.prototype, 'findLastIndex', {
      configurable: true,
      writable: true,
      value: function findLastIndex<T>(
        this: T[],
        predicate: (value: T, index: number, obj: T[]) => boolean,
        thisArg?: unknown
      ): number {
        for (let i = this.length - 1; i >= 0; i--) {
          if (predicate.call(thisArg, this[i], i, this)) {
            return i;
          }
        }
        return -1;
      },
    });
  }

  // 5. Map.prototype.getOrInsert / getOrInsertComputed (ES2025/2026 — Safari < 18.4)
  if (typeof Map !== 'undefined') {
    const mapProto = Map.prototype as Map<unknown, unknown> & {
      getOrInsert?: (key: unknown, defaultValue: unknown) => unknown;
      getOrInsertComputed?: (key: unknown, callbackFn: (key: unknown) => unknown) => unknown;
    };

    if (typeof mapProto.getOrInsert !== 'function') {
      Object.defineProperty(Map.prototype, 'getOrInsert', {
        configurable: true,
        writable: true,
        value: function getOrInsert<K, V>(this: Map<K, V>, key: K, defaultValue: V): V {
          if (this.has(key)) return this.get(key) as V;
          this.set(key, defaultValue);
          return defaultValue;
        },
      });
    }

    if (typeof mapProto.getOrInsertComputed !== 'function') {
      Object.defineProperty(Map.prototype, 'getOrInsertComputed', {
        configurable: true,
        writable: true,
        value: function getOrInsertComputed<K, V>(
          this: Map<K, V>,
          key: K,
          callbackFn: (key: K) => V
        ): V {
          if (this.has(key)) return this.get(key) as V;
          const computed = callbackFn(key);
          this.set(key, computed);
          return computed;
        },
      });
    }
  }

  if (typeof WeakMap !== 'undefined') {
    const weakProto = WeakMap.prototype as WeakMap<object, unknown> & {
      getOrInsert?: (key: object, defaultValue: unknown) => unknown;
      getOrInsertComputed?: (key: object, callbackFn: (key: object) => unknown) => unknown;
    };

    if (typeof weakProto.getOrInsert !== 'function') {
      Object.defineProperty(WeakMap.prototype, 'getOrInsert', {
        configurable: true,
        writable: true,
        value: function getOrInsert<K extends object, V>(
          this: WeakMap<K, V>,
          key: K,
          defaultValue: V
        ): V {
          if (this.has(key)) return this.get(key) as V;
          this.set(key, defaultValue);
          return defaultValue;
        },
      });
    }

    if (typeof weakProto.getOrInsertComputed !== 'function') {
      Object.defineProperty(WeakMap.prototype, 'getOrInsertComputed', {
        configurable: true,
        writable: true,
        value: function getOrInsertComputed<K extends object, V>(
          this: WeakMap<K, V>,
          key: K,
          callbackFn: (key: K) => V
        ): V {
          if (this.has(key)) return this.get(key) as V;
          const computed = callbackFn(key);
          this.set(key, computed);
          return computed;
        },
      });
    }
  }

  // 6. Uint8Array.fromBase64 / Uint8Array.prototype.toBase64 (Safari < 18.2)
  const Uint8Ctor = Uint8Array as typeof Uint8Array & {
    fromBase64?: (str: string) => Uint8Array;
  };
  if (typeof Uint8Ctor.fromBase64 !== 'function') {
    Object.defineProperty(Uint8Array, 'fromBase64', {
      configurable: true,
      writable: true,
      value: function fromBase64(base64Str: string): Uint8Array {
        const clean = String(base64Str || '').replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/');
        const binary = atob(clean);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
      },
    });
  }

  const uint8Proto = Uint8Array.prototype as Uint8Array & {
    toBase64?: () => string;
  };
  if (typeof uint8Proto.toBase64 !== 'function') {
    Object.defineProperty(Uint8Array.prototype, 'toBase64', {
      configurable: true,
      writable: true,
      value: function toBase64(this: Uint8Array): string {
        const chunkSize = 0x8000;
        let binary = '';
        for (let i = 0; i < this.length; i += chunkSize) {
          const slice = this.subarray(i, Math.min(i + chunkSize, this.length));
          binary += String.fromCharCode.apply(null, slice as unknown as number[]);
        }
        return btoa(binary);
      },
    });
  }

  // 7. structuredClone fallback (Safari < 15.4)
  if (typeof globalThis.structuredClone !== 'function') {
    Object.defineProperty(globalThis, 'structuredClone', {
      configurable: true,
      writable: true,
      value: function structuredCloneFallback<T>(value: T): T {
        if (value === null || typeof value !== 'object') return value;
        if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
        if (value instanceof Uint8Array) return new Uint8Array(value) as unknown as T;
        if (Array.isArray(value)) return value.map((item) => structuredCloneFallback(item)) as unknown as T;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          out[k] = structuredCloneFallback(v);
        }
        return out as T;
      },
    });
  }

  // 8. crypto.randomUUID fallback (Safari < 15.4 or non-secure context)
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID !== 'function') {
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      configurable: true,
      writable: true,
      value: function randomUUIDFallback(): `${string}-${string}-${string}-${string}-${string}` {
        const bytes = new Uint8Array(16);
        if (typeof globalThis.crypto.getRandomValues === 'function') {
          globalThis.crypto.getRandomValues(bytes);
        } else {
          for (let i = 0; i < 16; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
          }
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
        return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}` as `${string}-${string}-${string}-${string}-${string}`;
      },
    });
  }
})();

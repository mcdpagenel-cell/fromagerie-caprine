const jar = new Map();

export function __setMockCookie(name, value) {
  if (value == null) jar.delete(name);
  else jar.set(name, value);
}
export function __clearMockCookies() { jar.clear(); }

export async function cookies() {
  return {
    get(name) {
      const value = jar.get(name);
      return value == null ? undefined : { name, value };
    },
    set() {},
    delete(name) { jar.delete(name); },
  };
}
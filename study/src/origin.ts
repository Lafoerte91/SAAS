export function originHost(origin: string | undefined): string | undefined {
  if (origin === undefined || origin.length > 300 || !URL.canParse(origin)) {
    return undefined;
  }
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.port !== '' || url.origin !== origin) {
    return undefined;
  }
  return url.hostname;
}

export function originAllowedForDomain(origin: string | undefined, domain: string): boolean {
  const host = originHost(origin) 
  if(!host) return false
  if(host === domain || host.endsWith('.' + domain)) {
    return true
  }
  return false
}

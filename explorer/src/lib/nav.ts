/**
 * `aria-current` value for a navigation link: "page" on the linked page
 * itself, "true" elsewhere in its section, undefined otherwise.
 */
export function ariaCurrent(
  pathname: string,
  href: string,
  section: string[] = [],
): 'page' | 'true' | undefined {
  if (pathname.replace(/\/+$/, '') === href) return 'page';
  return [href, ...section].some((prefix) => pathname.startsWith(`${prefix}/`)) ? 'true' : undefined;
}

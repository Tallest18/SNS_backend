/** Names as people type them in one box. */

export function splitName(name: string): { firstName: string; lastName: string | null } {
  const [first, ...rest] = name.trim().split(/\s+/);
  return { firstName: first || name, lastName: rest.length ? rest.join(' ') : null };
}

export function fullName(person: { firstName: string | null; lastName: string | null }): string {
  return [person.firstName, person.lastName].filter(Boolean).join(' ') || 'Guest';
}

/** A first name for a greeting, or "there" ("Hey there"). */
export function greetingName(firstName: string | null | undefined): string {
  return firstName?.trim().split(/\s+/)[0] || 'there';
}

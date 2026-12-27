/**
 * The address to go back to, only when it is one of the app's own: any other
 * could be a script (javascript:) or a stranger's site.
 */
export const safeReturnUrl = (url: string | null, allowed?: string[]) => {
  // Not `origin`: that is "null" for the phone app's own scheme.
  const site = (value: string) => {
    const { protocol, host } = new URL(value);
    return `${protocol}//${host}`;
  };

  try {
    return url && allowed?.some(($) => site($) === site(url)) ? url : null;
  } catch {
    return null;
  }
};

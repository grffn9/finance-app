/** What the server wrote into the page when it sent it (src/http/app.ts). Null in the phone app, which ships its own copy. */
const served = () => document.querySelector<HTMLMetaElement>('meta[name="finance-app-server"]')?.content ?? null;

/** True on the website, which already knows its server. The phone app has to ask for the address. */
export const servedByItsServer = () => served() !== null;

/** True when Cloudflare Access signs people in, so the app has no login form, members page or session of its own. */
export const signsInWithAccess = () => served() === 'cloudflare-access';

/** Cloudflare answers this address on every site behind Access. It signs the person out of all of them. */
export const ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout';

/** Leaving the page, in one place so tests can watch it. */
export const browser = { open: (url: string) => window.location.assign(url), reload: () => window.location.reload() };

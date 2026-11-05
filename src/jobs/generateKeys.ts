// Prints fresh secrets for .env. Run once; never commit the output.
import { randomBytes } from 'node:crypto';

console.log(`APP_API_KEY=${randomBytes(32).toString('base64url')}`);
console.log(`TOKEN_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`);

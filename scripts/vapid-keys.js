#!/usr/bin/env node
// Make the one key pair that lets this server send push notifications.
//
//   npm run push:keys
//
// Run it once, ever. Paste the two lines it prints into .env locally and into
// Render's environment variables for the deploy, and keep them.
//
// Read this part twice: the key pair is the server's identity to Chrome's and
// Apple's push services, and every subscription a phone creates is tied to the
// public half. Generate a new pair and every phone that had alerts switched on
// goes silent — not with an error, just nothing — until each person turns them
// on again on each device. So these are not keys to rotate on a whim, and they
// are not keys to lose: back them up with the database password.
//
// The private half signs a short-lived token on every send. It is not a
// password to anything else and it cannot read anything, but it can send push
// notifications as this app, so keep it out of the repository like any secret.

const webpush = require('web-push');

const keys = webpush.generateVAPIDKeys();

console.log(`
Add these three lines to .env (and to Render's environment variables):

VAPID_PUBLIC_KEY=${keys.publicKey}
VAPID_PRIVATE_KEY=${keys.privateKey}
VAPID_SUBJECT=mailto:you@example.com

Change the address on the last line to a real inbox someone reads. Chrome and
Apple use it to reach you if this app ever starts sending something broken; it
is never shown to anyone being notified.

Generate this once and keep it. A new pair silently switches off alerts on
every phone that already has them on.
`.trim() + '\n');

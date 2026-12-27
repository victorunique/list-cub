#!/usr/bin/env node
import crypto from 'node:crypto';

const pepper = crypto.randomBytes(32).toString('base64url');
const setupToken = crypto.randomBytes(24).toString('base64url');
const setupTokenHash = crypto.createHash('sha256').update(setupToken).digest('hex');
const expiresAt = Math.floor(Date.now() / 1000) + 30 * 60; // 30 minutes

console.log('=== ListCub One-Time Setup Secrets ===\n');
console.log('1. Save these in Cloudflare Dashboard -> Workers & Pages -> listcub -> Settings -> Variables and Secrets (as Secrets):');
console.log(`   SERVER_PEPPER=${pepper}`);
console.log(`   SETUP_TOKEN_HASH=${setupTokenHash}`);
console.log(`   SETUP_TOKEN_EXPIRES_AT=${expiresAt}`);
console.log('');
console.log('2. Keep this one-time Setup Token private and paste it into the ListCub web setup wizard within 30 minutes:');
console.log(`   SETUP_TOKEN=${setupToken}`);
console.log('');
console.log('NOTE: Never commit SERVER_PEPPER or SETUP_TOKEN to Git. Keep a backup of SERVER_PEPPER separate from your D1 database.');

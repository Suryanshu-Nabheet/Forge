import { checkSignupRateLimitAsync } from "@forge/db";

const ip = process.env.FORGE_RATE_LIMIT_TEST_IP;
const attempts = Number(process.env.FORGE_RATE_LIMIT_ATTEMPTS ?? "1");
if (!ip || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 100) {
  throw new Error("rate-limit fixture requires an IP and a bounded attempt count");
}

let decision = { allowed: true, retryAfterSeconds: 0 };
for (let attempt = 0; attempt < attempts; attempt++) {
  decision = await checkSignupRateLimitAsync(ip);
}

await new Promise<void>((resolve, reject) => {
  process.stdout.write(JSON.stringify(decision), (error) => error ? reject(error) : resolve());
});
process.exit(0);

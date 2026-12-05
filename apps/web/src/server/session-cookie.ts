export function sessionCookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/" as const,
    maxAge,
    secure: process.env.NODE_ENV === "production",
  };
}

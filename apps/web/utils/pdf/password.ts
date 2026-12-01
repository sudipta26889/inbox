// pdf.js throws this for password-protected files (common for bank statements):
// expected input, not a fault.
export function isPasswordProtectedPdfError(error: unknown) {
  return error instanceof Error && error.name === "PasswordException";
}

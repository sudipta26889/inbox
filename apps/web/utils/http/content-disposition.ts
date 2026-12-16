/** A header value for a file name that comes from the sender of a mail. */
export function contentDisposition(
  type: "attachment" | "inline",
  filename: string | undefined,
) {
  const encoded = encodeURIComponent(
    filename?.toWellFormed() || "attachment",
  ).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename*=UTF-8''${encoded}`;
}

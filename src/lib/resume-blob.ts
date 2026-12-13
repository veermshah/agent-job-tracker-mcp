import { log } from "./log";

/** Uploads a resume PDF when BLOB_READ_WRITE_TOKEN is set. Otherwise the caller stores the bytes in Postgres. */
export async function putResumePdf(userId: string, id: string, pdf: Uint8Array): Promise<{ url: string; pathname: string } | null> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return null;
  try {
    const { put } = await import("@vercel/blob");
    const blob = await put(`resumes/${userId}/${id}.pdf`, Buffer.from(pdf), {
      access: "private",
      token,
      contentType: "application/pdf",
      addRandomSuffix: true,
    });
    return { url: blob.url, pathname: blob.pathname };
  } catch (err) {
    log.error("resume_blob_failed", { reason: err instanceof Error ? err.name : "unknown" });
    return null;
  }
}

export async function readResumeBlob(url: string): Promise<Uint8Array | null> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return null;
  try {
    const { get } = await import("@vercel/blob");
    const result = await get(url, { access: "private", token });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return new Uint8Array(await new Response(result.stream).arrayBuffer());
  } catch (err) {
    log.error("resume_blob_read_failed", { reason: err instanceof Error ? err.name : "unknown" });
    return null;
  }
}

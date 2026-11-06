// Attachment bytes for mail live in the same S3-compatible bucket as the
// genie-storage MCP (BUCKET_*), under mail/<messageId>/. Without a bucket the
// attachment is recorded as metadata only.

import { PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import { getS3Client, getBucketName } from "../vps/mcp-storage-server.js";
import { safeFilename } from "./mail-format.js";

export function isMailStorageConfigured(): boolean {
  return getS3Client() !== null;
}

/** Upload one attachment; returns its key, or null when no bucket is configured. */
export async function putMailAttachment(messageId: string, filename: string, contentType: string, content: Uint8Array): Promise<string | null> {
  const s3 = getS3Client();
  if (!s3) return null;
  const key = `mail/${messageId}/${randomUUID()}-${safeFilename(filename)}`;
  await s3.send(new PutObjectCommand({ Bucket: getBucketName(), Key: key, Body: content, ContentType: contentType }));
  return key;
}

/** Short-lived download URL that saves under the original filename. */
export async function mailAttachmentUrl(key: string, filename: string, inline: boolean): Promise<string> {
  const s3 = getS3Client();
  if (!s3) throw new Error("Attachment storage (BUCKET_*) is not configured");
  const disposition = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`;
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: getBucketName(), Key: key, ResponseContentDisposition: disposition }), { expiresIn: 300 });
}

/** Best-effort delete (permanent mail deletion). */
export async function deleteMailAttachment(key: string): Promise<void> {
  const s3 = getS3Client();
  if (!s3) return;
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: getBucketName(), Key: key }));
  } catch (err: unknown) {
    console.warn(`[mail] could not delete attachment ${key}:`, err instanceof Error ? err.message : String(err));
  }
}

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/** Independent keys for authentication and credential encryption. */
export class WebsiteSecrets {
  constructor(private readonly secret: string) {
    if (Buffer.byteLength(secret) < 32) throw new Error("CLEW_WEBSITE_SECRET must contain at least 32 bytes");
  }
  derive(purpose: string): Buffer { return createHmac("sha256", this.secret).update(`clew-website:v1:${purpose}`).digest(); }
  credentials(ownerId: string) {
    const key = this.derive("credentials");
    return {
      seal: (value: string, identity: string): string => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from(JSON.stringify([ownerId, identity])));
        const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return ["clew-key-v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
      },
      open: (value: string, identity: string): string => {
        const [version, iv, tag, body, extra] = value.split(".");
        if (version !== "clew-key-v1" || !iv || !tag || !body || extra) throw new Error("Encrypted credential is invalid");
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
        decipher.setAAD(Buffer.from(JSON.stringify([ownerId, identity])));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
      },
    };
  }
}

// Sealed trade messages: crypto_box_seal to the recipient identity's curve25519 form (as Rocket's DMs).
import sodium from 'sodium-native';

export const MAX_PLAIN = 48 * 1024;

function curvePublic(hex) {
  const out = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES);
  sodium.crypto_sign_ed25519_pk_to_curve25519(out, Buffer.from(hex, 'hex'));
  return out;
}

export function sealer(wallet) {
  const pk = Buffer.alloc(sodium.crypto_box_PUBLICKEYBYTES), sk = sodium.sodium_malloc(sodium.crypto_box_SECRETKEYBYTES);
  sodium.crypto_sign_ed25519_pk_to_curve25519(pk, wallet.publicKey);
  sodium.crypto_sign_ed25519_sk_to_curve25519(sk, wallet.secretKey);
  return {
    seal(value, toHex) {
      const message = Buffer.from(JSON.stringify(value));
      if (message.length > MAX_PLAIN) throw Object.assign(new Error('message too large'), { code: 'too_large' });
      const box = Buffer.alloc(message.length + sodium.crypto_box_SEALBYTES);
      sodium.crypto_box_seal(box, message, curvePublic(toHex));
      return box.toString('base64url');
    },
    open(encoded) {
      if (typeof encoded !== 'string' || encoded.length > 4 * MAX_PLAIN || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
      const box = Buffer.from(encoded, 'base64url');
      const size = box.length - sodium.crypto_box_SEALBYTES;
      if (size < 2 || size > MAX_PLAIN) return null;
      const message = Buffer.alloc(size);
      try {
        if (!sodium.crypto_box_seal_open(message, box, pk, sk)) return null;
        const value = JSON.parse(message.toString());
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
      } catch { return null; }
    },
  };
}

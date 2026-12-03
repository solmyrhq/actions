"use strict";

const FINGERPRINT_TOKEN = /SHA256:[A-Za-z0-9+/]+=*/g;
const BASE64_BODY = /^[A-Za-z0-9+/]+=*$/;

const SHA256_BODY_LENGTH = 43;

const PQ_KEX_ALGORITHMS = [
  "mlkem768x25519-sha256",
  "sntrup761x25519-sha512",
  "sntrup761x25519-sha512@openssh.com",
];

// Filters `ssh -Q kex` output to the post-quantum algorithms this client supports.
function selectPqKexAlgorithms(supportedOutput) {
  const supported = new Set(
    supportedOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const selected = PQ_KEX_ALGORITHMS.filter((algorithm) => supported.has(algorithm));
  if (selected.length === 0) {
    throw new Error(
      `The runner's OpenSSH client supports no post-quantum key exchange algorithm. It must support one of: ${PQ_KEX_ALGORITHMS.join(", ")}.`,
    );
  }
  return selected;
}

// Returns the pin in OpenSSH's unpadded `%f` format; accepts `ssh-keygen -l` output or bare base64.
function normaliseFingerprint(value) {
  const tokens = [...new Set(value.match(FINGERPRINT_TOKEN) ?? [])];
  if (tokens.length > 1) {
    throw new Error(`host-fingerprint contains ${tokens.length} fingerprints. Store exactly one.`);
  }
  const body = (tokens.length === 1 ? tokens[0].slice("SHA256:".length) : value.replace(/\s+/g, "")).replace(/=+$/, "");
  if (!BASE64_BODY.test(body) || body.length !== SHA256_BODY_LENGTH) {
    throw new Error("host-fingerprint is not a SHA256 fingerprint. Use 'SHA256:<base64>' or the base64 body alone.");
  }
  return `SHA256:${body}`;
}

function validateHost(host) {
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(host)) {
    throw new Error("host must be a tailnet hostname or address.");
  }
  return host;
}

function assertConfigSafe(value) {
  if (!/^[A-Za-z0-9/._-]+$/.test(value)) {
    throw new Error(`Path contains characters outside [A-Za-z0-9/._-] and cannot be written to an SSH config: ${JSON.stringify(value)}`);
  }
  return value;
}

// Returns a KnownHostsCommand script invoked as `<script> %f %H %t %K`.
function knownHostsScript(pin) {
  return [
    "#!/bin/sh",
    `[ "$1" = "${pin}" ] || exit 0`,
    `printf '%s %s %s\\n' "$2" "$3" "$4"`,
    "",
  ].join("\n");
}

function sshConfig({ host, tailscale, socket, knownHostsCommand, kexAlgorithms = PQ_KEX_ALGORITHMS }) {
  for (const value of [tailscale, socket, knownHostsCommand]) {
    assertConfigSafe(value);
  }
  if (!Array.isArray(kexAlgorithms) || kexAlgorithms.length === 0) {
    throw new Error("kexAlgorithms must contain at least one key exchange algorithm.");
  }
  for (const algorithm of kexAlgorithms) {
    if (!PQ_KEX_ALGORITHMS.includes(algorithm)) {
      throw new Error(`Key exchange algorithm is not in the post-quantum allowlist: ${JSON.stringify(algorithm)}`);
    }
  }
  validateHost(host);
  return [
    `Host ${host}`,
    `    ProxyCommand "${tailscale}" --socket="${socket}" nc %h %p`,
    `    KnownHostsCommand "${knownHostsCommand}" %f %H %t %K`,
    "    HostKeyAlgorithms ssh-ed25519",
    `    KexAlgorithms ${kexAlgorithms.join(",")}`,
    "    StrictHostKeyChecking yes",
    "    UserKnownHostsFile /dev/null",
    "    GlobalKnownHostsFile /dev/null",
    "    UpdateHostKeys no",
    "",
  ].join("\n");
}

module.exports = {
  PQ_KEX_ALGORITHMS,
  normaliseFingerprint,
  validateHost,
  selectPqKexAlgorithms,
  knownHostsScript,
  sshConfig,
};

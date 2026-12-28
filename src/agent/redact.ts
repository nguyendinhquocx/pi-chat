/** Best-effort removal of credentials before text reaches the helper or leaves the machine. */
const PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
	[/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, "Bearer [hidden]"],
	[/\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, "[hidden]"],
	[/\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g, "[hidden]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]"],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g, "[hidden]"],
	// NAME_KEY=value, TOKEN: value, "password": "value"
	[/\b([A-Za-z0-9_]*(?:_KEY|_TOKEN|_SECRET|PASSWORD|PASSWD|APIKEY))(["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, "$1$2[hidden]"],
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[hidden]@"],
];

export function redact(text: string): string {
	return PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

export const looksSecret = (text: string): boolean => redact(text) !== text;

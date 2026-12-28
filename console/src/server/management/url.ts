export const managementUrl = (value: string) => {
	const url = URL.parse(value);
	if (!url) return undefined;
	const path = url.pathname.replace(/\/$/, "");
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!path.endsWith("/v8/management")
	)
		return undefined;
	return `${url.origin}${path}`;
};

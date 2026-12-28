export interface Range {
	readonly from: string;
	readonly to: string;
}

export const previousRange = (range: Range): Range => {
	const span = Date.parse(range.to) - Date.parse(range.from);
	return { from: new Date(Date.parse(range.from) - span).toISOString(), to: range.from };
};

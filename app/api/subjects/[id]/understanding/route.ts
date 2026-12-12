import { getSubject, subjectUnderstanding } from "@/src/server";

/** papersplainer: the understanding bar's numbers (null for a topic). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getSubject(id)) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ meter: subjectUnderstanding(id) });
}

import { getSubject, startTest, submitTest, testState, TestSubmitError } from "@/src/server";

/**
 * papersplainer: the paper's final test (Practice tab). GET: where it
 * stands (the open attempt without its answers, the last graded one, the
 * best score). POST {action: "start"}: write a fresh set of 20. POST
 * {action: "submit", attemptId, answers}: grade it here, on the server.
 */

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getSubject(id)) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json(testState(id));
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const subject = getSubject(id);
	if (!subject) return Response.json({ error: "Not found" }, { status: 404 });
	if (subject.kind !== "paper") return Response.json({ error: "Only a paper has a final test" }, { status: 400 });
	const body = (await req.json().catch(() => null)) as { action?: unknown; attemptId?: unknown; answers?: unknown } | null;
	if (body?.action === "start") return Response.json(startTest(id));
	if (body?.action === "submit") {
		if (typeof body.attemptId !== "string" || !Array.isArray(body.answers) || !body.answers.every((a) => a === null || typeof a === "number")) {
			return Response.json({ error: "attemptId and answers (numbers or null) are required" }, { status: 400 });
		}
		try {
			const graded = submitTest(id, body.attemptId, body.answers as (number | null)[]);
			return Response.json({ graded, state: testState(id) });
		} catch (error) {
			if (error instanceof TestSubmitError) return Response.json({ error: error.message }, { status: 409 });
			throw error;
		}
	}
	return Response.json({ error: 'action must be "start" or "submit"' }, { status: 400 });
}

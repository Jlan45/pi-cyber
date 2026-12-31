import { Button, Stack, Text } from "@earendil-works/elanor-react";
import type { RequestFormProps } from "@earendil-works/pi-roam/v1/web";

interface ShellProps {
	text: string;
	code?: string;
	answer: (value: { allow: boolean }) => Promise<void>;
	status: string;
	mine?: { allow: boolean } | null;
	canAnswer: boolean;
	pending: boolean;
	failed: boolean;
}

function renderShell(p: ShellProps) {
	const { answer, status, mine, canAnswer, pending, failed } = p;
	const finished = status !== "open" || mine !== undefined;
	return (
		<Stack gap="small" align="stretch">
			<Text style={{ fontSize: 12, whiteSpace: "pre-wrap", margin: 0 }}>{p.text}</Text>
			{p.code ? (
				<pre
					style={{
						fontSize: 12,
						whiteSpace: "pre-wrap",
						wordBreak: "break-all",
						padding: 8,
						borderRadius: 6,
						background: "rgba(128,128,128,0.1)",
						margin: 0,
					}}
				>
					{p.code}
				</pre>
			) : null}
			{finished ? (
				<Text style={{ fontSize: 12, margin: 0 }}>
					{mine ? (mine.allow ? "已允许" : "已拒绝") : `审批已结束 (${status})`}
				</Text>
			) : canAnswer ? (
				<Stack direction="row" gap="small">
					<Button
						density="compact"
						pending={pending}
						disabled={pending}
						onClick={() => void answer({ allow: true })}
					>
						允许
					</Button>
					<Button
						density="compact"
						hierarchy="tertiary"
						disabled={pending}
						onClick={() => void answer({ allow: false })}
					>
						拒绝
					</Button>
				</Stack>
			) : (
				<Text style={{ fontSize: 12, margin: 0 }}>等待有权限的成员审批…</Text>
			)}
			{failed ? <Text style={{ fontSize: 12, margin: 0 }}>提交未成功，请重试。</Text> : null}
		</Stack>
	);
}

export function BashApprovalForm(props: RequestFormProps<{ command: string; reason: string }, { allow: boolean }>) {
	return renderShell({
		text: props.input.reason || "范围外或高噪音命令请求执行",
		code: props.input.command,
		answer: props.answer,
		status: props.status,
		mine: props.mine,
		canAnswer: props.canAnswer,
		pending: props.pending,
		failed: props.failed,
	});
}

export function ScopeApprovalForm(props: RequestFormProps<{ summary: string }, { allow: boolean }>) {
	return renderShell({
		text: props.input.summary,
		answer: props.answer,
		status: props.status,
		mine: props.mine,
		canAnswer: props.canAnswer,
		pending: props.pending,
		failed: props.failed,
	});
}

import { Button, CodeSnippet, InlineCode, Stack, Text } from "@earendil-works/elanor-react";
import type { RequestFormProps } from "@earendil-works/pi-roam/v1/web";
import type { ReactNode } from "react";
import styles from "./forms.module.css";
import { Banner, Chip } from "./shared-ui.tsx";

interface ShellProps {
	text: string;
	code?: string;
	meta?: ReactNode;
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
			<Text className={styles.text}>{p.text}</Text>
			{p.meta}
			{p.code ? <CodeSnippet>{p.code}</CodeSnippet> : null}
			{finished ? (
				<Stack align="start">
					<Chip semantic={mine ? (mine.allow ? "positive" : "negative") : "neutral"}>
						{mine ? (mine.allow ? "已允许执行" : "已拒绝") : `审批已结束 (${status})`}
					</Chip>
				</Stack>
			) : canAnswer ? (
				<Stack direction="row" gap="small" wrap="wrap">
					<Button
						density="compact"
						hierarchy="primary"
						semantic="positive"
						pending={pending}
						disabled={pending}
						onClick={() => void answer({ allow: true })}
					>
						允许执行
					</Button>
					<Button
						density="compact"
						hierarchy="secondary"
						semantic="negative"
						disabled={pending}
						onClick={() => void answer({ allow: false })}
					>
						拒绝
					</Button>
				</Stack>
			) : (
				<Text className={styles.note}>等待有权限的成员审批…</Text>
			)}
			{failed ? <Banner kind="error">提交未成功，请检查网络后重试。</Banner> : null}
		</Stack>
	);
}

export function BashApprovalForm(
	props: RequestFormProps<
		{ command: string; reason: string; kind?: string; targets?: readonly string[] },
		{ allow: boolean }
	>,
) {
	return renderShell({
		text: props.input.reason || "范围外或高噪音命令请求执行",
		code: props.input.command,
		meta:
			props.input.targets && props.input.targets.length > 0 ? (
				<Stack direction="row" gap="xSmall" wrap="wrap">
					{props.input.targets.slice(0, 6).map((t) => (
						<InlineCode key={t}>{t}</InlineCode>
					))}
				</Stack>
			) : undefined,
		answer: props.answer,
		status: props.status,
		mine: props.mine,
		canAnswer: props.canAnswer,
		pending: props.pending,
		failed: props.failed,
	});
}

export function ScopeApprovalForm(
	props: RequestFormProps<
		{ summary: string; inScope?: readonly string[]; outOfScope?: readonly string[] },
		{ allow: boolean }
	>,
) {
	return renderShell({
		text: props.input.summary,
		code: [
			props.input.inScope?.length ? `in_scope:\n  ${props.input.inScope.join("\n  ")}` : "",
			props.input.outOfScope?.length ? `out_of_scope:\n  ${props.input.outOfScope.join("\n  ")}` : "",
		]
			.filter(Boolean)
			.join("\n\n"),
		answer: props.answer,
		status: props.status,
		mine: props.mine,
		canAnswer: props.canAnswer,
		pending: props.pending,
		failed: props.failed,
	});
}

import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { TranscriptSource } from "../../shared/dto/import.ts";
import { FieldHint, TEXT_ACTION_CLASS, TextAction } from "../ui/notice.tsx";
import { Select } from "../ui/select.tsx";

/** How far the list of transcription models has been read, as the hint under 「语音转写」 needs it. */
export type AsrListState = "loading" | "failed" | "read";

/**
 * 「字幕来源」 of the link tab: platform subtitles first (the default), or transcription
 * straight away. The hint under it says what the choice does and, for transcription, what
 * stands in its way: a model list that could not be read (with a retry), or no model to
 * transcribe with yet (the Task would wait for one). The way to the settings is offered only
 * when no model is configured at all; with models there, 「暂不选择」 was a choice made in the
 * field beside it, and leaving the page would lose the pasted links. While the list or the
 * user's default model is being read it says nothing rather than guess.
 */
export function TranscriptSourceField(props: {
  id: string;
  value: TranscriptSource;
  onChange: (value: TranscriptSource) => void;
  asrList: AsrListState;
  /** Whether a transcription model is chosen for this import. */
  asrModelChosen: boolean;
  /** Whether any transcription model is configured at all; without one the hint links to the settings. */
  asrModelsExist: boolean;
  onRetryAsrList: () => void;
}) {
  const { t } = useTranslation();
  const hintId = `${props.id}-hint`;
  const hint = transcriptSourceHint(props);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-sm">
      <label htmlFor={props.id}>{t("shell.newPage.transcriptSource.label")}</label>
      <Select
        id={props.id}
        value={props.value}
        options={[
          { value: "platform", label: t("shell.newPage.transcriptSource.platform") },
          { value: "asr", label: t("shell.newPage.transcriptSource.asr") },
        ]}
        onChange={props.onChange}
        placeholder={t("shell.newPage.transcriptSource.platform")}
        describedBy={hint === undefined ? undefined : hintId}
        testId="new-transcript-source"
      />
      {hint === undefined ? null : (
        <FieldHint id={hintId} testId="new-transcript-source-hint">
          {hint === "asrListFailed" ? (
            <>
              {t("shell.newPage.transcriptSource.asrListFailed")}
              <Separator />
              <TextAction onClick={props.onRetryAsrList} data-testid="new-transcript-source-retry">
                {t("common.action.retry")}
              </TextAction>
            </>
          ) : hint === "noAsrModel" && !props.asrModelsExist ? (
            <>
              {t("shell.newPage.transcriptSource.noAsrModel")}
              <Separator />
              <Link to="/settings/models" className={TEXT_ACTION_CLASS} data-testid="new-transcript-source-configure">
                {t("common.action.goConfigure")}
              </Link>
            </>
          ) : (
            t(`shell.newPage.transcriptSource.${hint}`)
          )}
        </FieldHint>
      )}
    </div>
  );
}

type TranscriptSourceHint = "platformHint" | "asrHint" | "asrListFailed" | "noAsrModel";

function transcriptSourceHint(props: { value: TranscriptSource; asrList: AsrListState; asrModelChosen: boolean }): TranscriptSourceHint | undefined {
  if (props.value === "platform") return "platformHint";
  if (props.asrList === "loading") return undefined;
  if (props.asrList === "failed") return "asrListFailed";
  return props.asrModelChosen ? "asrHint" : "noAsrModel";
}

/** A visual dot; read aloud as a pause so the sentence and the action do not run together. */
function Separator() {
  const { t } = useTranslation();
  return (
    <>
      <span aria-hidden="true" className="mx-1.5">
        ·
      </span>
      <span className="sr-only">{t("shell.newPage.transcriptSource.pause")}</span>
    </>
  );
}

/** The addition to the recognition line for a link already in the library while transcription is chosen. */
export function TranscriptSourceInLibraryNote() {
  const { t } = useTranslation();
  return <span data-testid="new-transcript-source-in-library">{t("shell.newPage.transcriptSource.inLibrary")}</span>;
}

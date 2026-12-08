import {
  useAgentComposer,
  type AgentChatComposerProps,
  type AgentChatModes,
} from "./useAgentComposer";
import { AttachmentChips, ComposerBar, ComposerModes, DropOverlay } from "./AgentChatComposerParts";

export type { AgentChatComposerProps, AgentChatModes };

export function AgentChatComposer(props: AgentChatComposerProps) {
  const chat = useAgentComposer(props);
  return (
    <form
      ref={chat.root}
      data-expanded={chat.focused || chat.busy || props.running ? "" : undefined}
      className="hf-agent-composer relative cursor-text"
      onClick={() => {
        chat.setFocused(true);
        chat.field.current?.focus();
      }}
      onSubmit={chat.onSubmit}
      onDragOver={chat.onDragOver}
      onDragLeave={chat.onDragLeave}
      onDrop={chat.onDrop}
    >
      <DropOverlay show={chat.dropping} />
      <input
        ref={chat.picker}
        type="file"
        multiple
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          chat.takeFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <AttachmentChips
        files={chat.files}
        onRemove={(index) =>
          chat.setFiles((current) => current.filter((_, item) => item !== index))
        }
      />
      <ComposerBar
        value={props.value}
        onChange={props.onChange}
        running={props.running}
        recording={chat.speech.recording}
        showPlaceholder={!chat.busy && !chat.focused}
        inputRef={chat.field}
        onAttach={() => {
          chat.setFocused(true);
          chat.picker.current?.click();
        }}
        onVoice={() => {
          chat.setFocused(true);
          chat.speech.toggle(props.value);
        }}
        onStop={() => {
          chat.cancelSend();
          props.onStop();
        }}
        onFocus={() => chat.setFocused(true)}
      />
      <ComposerModes
        think={props.think}
        onThink={props.onThink}
        deepSearch={props.deepSearch}
        onDeepSearch={props.onDeepSearch}
        canClear={props.canClear}
        onClear={() => {
          chat.cancelSend();
          props.onClear();
        }}
      />
    </form>
  );
}

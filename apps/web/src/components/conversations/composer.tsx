"use client";

import * as React from "react";
import { SendHorizontal } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

interface ComposerProps {
  /** Send the message; the parent clears the box on success via `resetSignal`. */
  onSend: (message: string) => void;
  sending: boolean;
  /** Bumped by the parent after a successful send to clear the textarea. */
  resetSignal: number;
}

/** The human-takeover reply box (§11.4). Enter sends; Shift+Enter is a newline. */
export function Composer({ onSend, sending, resetSignal }: ComposerProps) {
  const [text, setText] = React.useState("");

  React.useEffect(() => {
    setText("");
  }, [resetSignal]);

  const trimmed = text.trim();

  function submit() {
    if (trimmed === "" || sending) return;
    onSend(trimmed);
  }

  return (
    <div className="border-t border-border p-3">
      <div className="flex items-end gap-2">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Type your reply… (Enter to send, Shift+Enter for a new line)"
          rows={2}
          maxLength={4000}
          disabled={sending}
          className="max-h-40 min-h-11 flex-1 resize-none"
          aria-label="Reply to customer"
        />
        <Button
          type="button"
          size="icon"
          onClick={submit}
          disabled={trimmed === "" || sending}
          aria-label="Send reply"
          title="Send reply"
        >
          <SendHorizontal aria-hidden />
        </Button>
      </div>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        Replies are sent as your team and cost 0 credits. The AI stays paused until you hand back.
      </p>
    </div>
  );
}

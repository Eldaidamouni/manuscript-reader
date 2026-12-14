import { CircleAlert, CircleCheck, MessageSquareText, X } from "lucide-react";
import { dismissToast, useToasts } from "./toasts";

const icons = { answer: MessageSquareText, problem: CircleAlert };

export default function Toaster() {
  const toasts = useToasts();
  return (
    <div className="notices" role="status" aria-live="polite">
      {toasts.map(({ id, title, detail, source, tone, href, action }) => {
        const Icon = tone ? icons[tone] : CircleCheck;
        const content = <><strong>{title}</strong>{detail && <span>{detail}</span>}{source && <small>{source}</small>}</>;
        return (
          <div className="notice" key={id}>
            <Icon size={18} aria-hidden="true" />
            {href ? <a href={href} onClick={() => dismissToast(id)}>{content}</a> : <div className="notice-text">{content}</div>}
            {action && (
              <button type="button" className="text-action" onClick={() => { dismissToast(id); action.run(); }}>{action.label}</button>
            )}
            <button type="button" className="icon-action" aria-label="Dismiss" onClick={() => dismissToast(id)}><X size={16} /></button>
          </div>
        );
      })}
    </div>
  );
}

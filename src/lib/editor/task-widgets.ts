import { WidgetType, type EditorView } from '@codemirror/view';
import { translate } from '../i18n';
import { loadLucideDataset, lucideIconBody } from '../lucide-icons';
import { setTaskComments, taskRowsField, type TaskRowMeta, type TaskRowOptions } from './task-rows';

const statusText = {
  pending: '{name}等待接取',
  running: '{name}执行中',
  delivered: '{name}已交付',
  cancelling: '{name}停止中',
};

export class TaskActivityWidget extends WidgetType {
  private readonly status: string;
  private readonly avatar: string | null;
  private readonly count: number;
  private readonly label: string;

  constructor(readonly taskId: string, meta: TaskRowMeta | undefined, readonly open: boolean, readonly interactive: boolean) {
    super();
    this.status = meta?.agent && meta.state ? translate(statusText[meta.state], { name: meta.agent.name }) : '';
    this.avatar = meta?.agent?.avatar ?? null;
    this.count = meta?.commentCount ?? 0;
    this.label = translate('评论 {count} 条', { count: this.count });
  }

  eq(other: TaskActivityWidget): boolean {
    return this.taskId === other.taskId && this.status === other.status && this.avatar === other.avatar &&
      this.label === other.label && this.open === other.open && this.interactive === other.interactive;
  }

  toDOM(view: EditorView): HTMLElement {
    const row = document.createElement('span');
    row.className = 'fm-task-activity';
    if (this.status) {
      if (this.avatar) {
        const image = document.createElement('img');
        image.alt = '';
        image.referrerPolicy = 'no-referrer';
        image.onerror = () => image.remove();
        image.src = this.avatar;
        row.append(image);
      }
      const text = document.createElement('span');
      text.textContent = this.status;
      text.title = this.status;
      row.append(text);
    }
    if (this.interactive || this.count) {
      const comments = document.createElement(this.interactive ? 'button' : 'span');
      comments.className = 'fm-task-comment-count';
      comments.setAttribute('aria-label', this.label);
      if (comments instanceof HTMLButtonElement) {
        comments.type = 'button';
        comments.setAttribute('aria-expanded', String(this.open));
        comments.onclick = () => setTaskComments(view, this.taskId);
      }
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      void loadLucideDataset().then(dataset => {
        icon.innerHTML = lucideIconBody(dataset, 'message-circle') ?? '';
      }).catch(() => icon.remove());
      comments.append(icon, String(this.count));
      row.append(comments);
    }
    return row;
  }
}

export class TaskCommentsWidget extends WidgetType {
  private static readonly cleanups = new WeakMap<HTMLElement, () => void>();
  constructor(readonly topicId: string, readonly taskId: string, readonly mount: NonNullable<TaskRowOptions['mountComments']>) {
    super();
  }

  eq(other: TaskCommentsWidget): boolean {
    return this.topicId === other.topicId && this.taskId === other.taskId && this.mount === other.mount;
  }

  toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('div');
    host.className = 'fm-task-comments';
    host.contentEditable = 'false';
    host.dataset.taskId = this.taskId;
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', translate('待办评论'));
    const unmount = this.mount(host, this.taskId, () => {
      if (host.isConnected && view.state.field(taskRowsField)?.topicId === this.topicId) setTaskComments(view, this.taskId, false);
    });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => view.requestMeasure());
    observer?.observe(host);
    TaskCommentsWidget.cleanups.set(host, () => {
      observer?.disconnect();
      unmount();
    });
    return host;
  }

  destroy(host: HTMLElement): void {
    TaskCommentsWidget.cleanups.get(host)?.();
    TaskCommentsWidget.cleanups.delete(host);
  }
}

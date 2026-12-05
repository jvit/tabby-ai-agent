import {
  AfterViewChecked,
  Directive,
  ElementRef,
  Input,
  OnDestroy,
} from "@angular/core";

/**
 * Animates the newly appended text of a streaming element.
 *
 * After every change-detection pass the directive compares the element's
 * current text with the previously seen text. The trailing part that was
 * just added is wrapped into an inline span and faded in with the Web
 * Animations API, so only the fresh words animate while the already
 * rendered text stays untouched (no flicker of the whole block).
 */
@Directive({
  selector: "[appStreamAppear]",
})
export class StreamAppearDirective implements AfterViewChecked, OnDestroy {
  /** When false the directive is disabled. */
  @Input() appStreamAppear: boolean = true;

  private previousText = "";
  private lastAnimated: HTMLElement | null = null;

  constructor(private host: ElementRef<HTMLElement>) {}

  ngAfterViewChecked(): void {
    if (!this.appStreamAppear) {
      this.previousText = this.host.nativeElement.textContent || "";
      return;
    }

    const current = this.host.nativeElement.textContent || "";
    if (current === this.previousText) {
      return;
    }

    const delta = this.computeDelta(current, this.previousText);
    this.previousText = current;
    if (!delta) {
      return;
    }

    this.restoreLast();
    this.animateDelta(delta);
  }

  ngOnDestroy(): void {
    this.restoreLast();
  }

  /**
   * Finds the text node that holds the end of the newly added tail and the
   * offset inside it where the previous text stopped. Returns null when
   * nothing new was appended.
   */
  private computeDelta(
    current: string,
    previous: string,
  ): { node: Text; offset: number } | null {
    let shared = 0;
    const max = Math.min(current.length, previous.length);
    while (shared < max && current[shared] === previous[shared]) {
      shared += 1;
    }

    if (shared >= current.length) {
      return null;
    }

    const walker = document.createTreeWalker(
      this.host.nativeElement,
      NodeFilter.SHOW_TEXT,
    );

    let node = walker.nextNode() as Text | null;
    let consumed = 0;
    let last: Text | null = null;

    while (node) {
      const length = (node.nodeValue || "").length;
      last = node;
      if (consumed + length > shared) {
        return { node, offset: shared - consumed };
      }
      consumed += length;
      node = walker.nextNode() as Text | null;
    }

    return last ? { node: last, offset: (last.nodeValue || "").length } : null;
  }

  /**
   * Wraps the newly added text tail into a span and fades it in.
   */
  private animateDelta(delta: { node: Text; offset: number }): void {
    const value = delta.node.nodeValue || "";
    const cut = Math.max(0, Math.min(delta.offset, value.length));
    const added = value.slice(cut);
    if (!added.trim()) {
      return;
    }

    const span = document.createElement("span");
    span.className = "stream-appear-token";
    span.textContent = added;

    const parent = delta.node.parentNode;
    if (!parent) {
      return;
    }

    delta.node.nodeValue = value.slice(0, cut);
    parent.insertBefore(span, delta.node.nextSibling);
    this.lastAnimated = span;

    if (typeof span.animate === "function") {
      span.animate(
        [
          { opacity: 0, transform: "translateY(2px)" },
          { opacity: 1, transform: "translateY(0)" },
        ],
        {
          duration: 520,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
    }
  }

  /** Unwraps the span created during the previous animation pass. */
  private restoreLast(): void {
    const span = this.lastAnimated;
    this.lastAnimated = null;
    if (!span || !span.parentNode) {
      return;
    }

    const textNode = document.createTextNode(span.textContent || "");
    span.parentNode.replaceChild(textNode, span);
  }
}

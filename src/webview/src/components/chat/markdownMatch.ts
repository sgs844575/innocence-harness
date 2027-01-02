import type { Element, Root } from "hast";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { excerptClass, searchMarkClass } from "./SearchExcerpt";

export interface MarkdownMatch {
  hit: SearchHit;
  offset: number;
  excerpt: string;
}

/** 在普通净化步骤之后仅拆分有准确源位置的文本节点。代码块、实体及跨节点命中保留原渲染，另列安全摘录。 */
export function markdownMatch({ hit, offset, excerpt }: MarkdownMatch) {
  return (tree: Root) => {
    const text = (value: string) => ({ type: "text" as const, value });
    const mark: Element = {
      type: "element", tagName: "mark", properties: { dataSearchCurrent: "", tabIndex: -1, className: searchMarkClass.split(" ") },
      children: [text(hit.match)],
    };
    const visit = (node: Root | Element): boolean => {
      for (const [index, child] of node.children.entries()) {
        if (child.type === "element") {
          if (!["pre", "code", "svg", "math", "button"].includes(child.tagName) && visit(child)) return true;
        } else if (child.type === "text" && child.position) {
          const { start, end } = child.position;
          if (start.offset === undefined || end.offset !== start.offset + child.value.length) continue;
          const at = offset - start.offset;
          if (at < 0 || !child.value.startsWith(hit.match, at)) continue;
          node.children.splice(index, 1, text(child.value.slice(0, at)), mark, text(child.value.slice(at + hit.match.length)));
          return true;
        }
      }
      return false;
    };
    if (visit(tree)) return;
    tree.children.push({
      type: "element", tagName: "aside", properties: { className: excerptClass.split(" ") },
      children: [
        { type: "element", tagName: "small", properties: { className: ["mb-2", "block", "text-(--color-muted)"] }, children: [text(excerpt)] },
        text(hit.before), mark, text(hit.after),
      ],
    });
  };
}

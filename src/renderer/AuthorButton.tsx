interface Props {
  author: string | null | undefined;
  className: string;
  onSelect: (author: string) => void;
  fallback?: string | null;
}

/** 书架三视图（封面墙 / 表格 / 书评册）共用的作者入口，保持统一的文案与可及名称 */
export function AuthorButton({ author, className, onSelect, fallback = null }: Props) {
  const name = author?.trim();
  if (!name) return fallback ? <>{fallback}</> : null;
  return (
    <button
      type="button"
      className={className}
      onClick={() => onSelect(name)}
      title={`查看「${name}」名下的作品`}
      aria-label={`查看作者「${name}」名下的作品`}
    >
      {name}
    </button>
  );
}

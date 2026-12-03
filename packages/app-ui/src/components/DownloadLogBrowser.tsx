import { useMemo, useState } from "react";

export interface DownloadLogFile {
  id: string;
  ticketKey: string;
  name: string;
  relativePath: string;
  size: number;
  modifiedAt: string;
}

interface DownloadLogBrowserProps {
  files: DownloadLogFile[];
  selected: Set<string>;
  disabled: boolean;
  onToggle: (paths: string[]) => void;
  formatSize: (size: number) => string;
}

interface LogFolder {
  name: string;
  relativePath: string;
  folders: Map<string, LogFolder>;
  files: DownloadLogFile[];
  descendantFiles: DownloadLogFile[];
  size: number;
}

function createFolder(name: string, relativePath: string): LogFolder {
  return { name, relativePath, folders: new Map(), files: [], descendantFiles: [], size: 0 };
}

/** Display the downloaded-file inventory in place; deletion still uses original file paths only. */
export function DownloadLogBrowser({
  files, selected, disabled, onToggle, formatSize,
}: DownloadLogBrowserProps): JSX.Element {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const tree = useMemo(() => {
    const root = createFolder("", "");
    for (const file of files) {
      const parts = file.relativePath.replace(/\\/g, "/").split("/");
      let folder = root;
      for (const name of parts.slice(0, -1)) {
        let child = folder.folders.get(name);
        if (!child) {
          child = createFolder(name, folder.relativePath ? `${folder.relativePath}/${name}` : name);
          folder.folders.set(name, child);
        }
        child.descendantFiles.push(file);
        child.size += file.size;
        folder = child;
      }
      folder.files.push(file);
    }
    return root;
  }, [files]);

  const toggleFolder = (relativePath: string): void => {
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  };

  const selectionCheckbox = (paths: string[], label: string): JSX.Element => {
    const count = paths.filter((path) => selected.has(path)).length;
    return (
      <input
        type="checkbox"
        aria-label={label}
        disabled={disabled}
        checked={paths.length > 0 && count === paths.length}
        ref={(input) => { if (input) input.indeterminate = count > 0 && count < paths.length; }}
        onChange={() => onToggle(paths)}
      />
    );
  };

  const renderFolder = (folder: LogFolder): JSX.Element => {
    const expanded = expandedFolders.has(folder.relativePath);
    return (
      <li key={folder.relativePath}>
        <div className="settings-row log-browser-row">
          <button
            type="button"
            className="log-browser-folder"
            aria-label={`文件夹 ${folder.relativePath}`}
            aria-expanded={expanded}
            disabled={disabled}
            onClick={() => toggleFolder(folder.relativePath)}
          >
            <span className="log-browser-disclosure" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
            <span>
              <strong>{folder.name}</strong>
              <span className="log-browser-detail">文件夹 · {folder.descendantFiles.length} 个日志文件 · {formatSize(folder.size)}</span>
            </span>
          </button>
          {selectionCheckbox(folder.descendantFiles.map((file) => file.relativePath), `选择文件夹 ${folder.relativePath} 中的日志文件`)}
        </div>
        {expanded && (
          <ul className="log-browser-children" aria-label={`文件夹 ${folder.relativePath} 的内容`}>
            {[...folder.folders.values()].map(renderFolder)}
            {folder.files.map((file) => (
              <li key={`file:${file.id}`}>
                <label className="settings-row log-browser-row">
                  <div>
                    <strong>{file.name}</strong>
                    <p>{file.ticketKey} · {file.relativePath} · {formatSize(file.size)} · {new Date(file.modifiedAt).toLocaleString()}</p>
                  </div>
                  {selectionCheckbox([file.relativePath], `选择日志文件 ${file.relativePath}`)}
                </label>
              </li>
            ))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div className="settings-row-list" aria-label="已下载日志文件">
      {files.length === 0 ? (
        <p className="muted">当前下载路径下没有可管理的工单日志文件。</p>
      ) : (
        <>
          <label className="settings-row log-browser-row">
            <strong>全选日志文件（{files.length}）</strong>
            {selectionCheckbox(files.map((file) => file.relativePath), "全选日志文件")}
          </label>
          <ul className="log-browser-tree" aria-label="日志文件夹树">
            {[...tree.folders.values()].map(renderFolder)}
          </ul>
        </>
      )}
    </div>
  );
}

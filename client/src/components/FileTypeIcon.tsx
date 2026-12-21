import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
} from 'lucide-react';
import { getFileCategory } from '../lib/files.js';

interface FileTypeIconProps {
  name: string;
  mimeType?: string;
  className?: string;
}

export function FileTypeIcon({ name, mimeType, className = 'h-4 w-4' }: FileTypeIconProps) {
  const category = getFileCategory(name, mimeType);
  switch (category) {
    case 'image':
      return <FileImage className={`${className} text-rose-500`} strokeWidth={1.85} />;
    case 'video':
      return <FileVideo className={`${className} text-indigo-500`} strokeWidth={1.85} />;
    case 'audio':
      return <FileAudio className={`${className} text-amber-500`} strokeWidth={1.85} />;
    case 'archive':
      return <FileArchive className={`${className} text-orange-500`} strokeWidth={1.85} />;
    case 'document':
      return <FileText className={`${className} text-sky-600 dark:text-sky-400`} strokeWidth={1.85} />;
    case 'code':
      return <FileCode2 className={`${className} text-emerald-600 dark:text-emerald-400`} strokeWidth={1.85} />;
    default:
      return <FileIcon className={`${className} text-ink-muted`} strokeWidth={1.85} />;
  }
}

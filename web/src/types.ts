export interface User {
  id: string;
  username: string;
  displayName: string;
  avatarColor?: string;
}

export interface Member {
  userId: string;
  displayName: string;
  location: string;
  percent: number | null;
  updatedAt: number | null;
  openedAt?: number | null;
}

export interface Book {
  id: string;
  title: string;
  author: string;
  format: 'epub' | 'pdf';
  sourceFormat: string;
  size: number;
  hasCover: boolean;
  coverUrl: string | null;
  uploadedBy: string;
  createdAt: number;
  progress: Member[];
  myPercent: number;
  myLocation: string;
  myFinishedAt: number | null;
  myOpenedAt: number | null;
  myUpdatedAt: number | null;
  annotationCount: number;
}

export interface Room {
  id: string;
  name: string;
  inviteCode: string;
  createdAt: number;
  members: User[];
  onlineUserIds?: string[];
}

export interface Annotation {
  id: string;
  bookId: string;
  userId: string;
  ownerName: string;
  type: 'highlight' | 'underline' | 'note' | 'bookmark';
  cfi: string;
  page: number | null;
  text: string;
  note: string;
  color: 'yellow' | 'green' | 'blue' | 'pink' | 'purple';
  tags: string[];
  visibility: 'shared' | 'private';
  createdAt: number;
  updatedAt: number;
}

export type ThemeKey = 'paper' | 'sepia' | 'green' | 'dark';

export interface ReaderSettings {
  theme: ThemeKey;
  fontSize: number;
  lineHeight: number;
  font: 'serif' | 'sans';
}

export const HL_COLORS: { key: 'yellow' | 'green' | 'blue' | 'pink'; label: string; hex: string }[] = [
  { key: 'yellow', label: '琥珀', hex: '#f2c14e' },
  { key: 'green', label: '青柠', hex: '#7cc47f' },
  { key: 'blue', label: '湖蓝', hex: '#6fa8e8' },
  { key: 'pink', label: '桃粉', hex: '#f08fa5' },
];

export const HL_FILL: Record<string, string> = {
  yellow: '#f2c14e',
  green: '#7cc47f',
  blue: '#6fa8e8',
  pink: '#f08fa5',
  purple: '#b79be7',
};

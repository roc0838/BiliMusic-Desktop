export type CommentPicture = {url: string; width?: number; height?: number}
export type BiliComment = {
  id: number
  rootId: number
  idText?: string
  rootIdText?: string
  parentId: number
  userId: number
  userName: string
  avatarUrl: string
  message: string
  emotes?: Record<string, string>
  pictures?: readonly CommentPicture[]
  createdAt: number
  likeCount: number
  liked: boolean
  replyCount: number
  replies: BiliComment[]
}
export type CommentPage = {items: BiliComment[]; next: number; isEnd: boolean; total: number}

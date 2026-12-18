import { createContext, useContext } from 'react'

/** 用户主动阅读历史或展开思考时，暂停跟随流式回复。 */
export const MessageScrollContext = createContext({
  scrollToBottom: () => {},
  pauseFollowing: () => {},
})

export const useScrollToBottom = () => useContext(MessageScrollContext).scrollToBottom
export const usePauseFollowing = () => useContext(MessageScrollContext).pauseFollowing

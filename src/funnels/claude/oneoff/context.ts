import { createContext, useContext } from 'react'

/** True inside `/quiz/claude-ai-certification-long` (the $4.99 funnel). The trial quiz shares the same screens. */
export const ClaudeOneoffContext = createContext(false)
export const useClaudeOneoff = () => useContext(ClaudeOneoffContext)

/** `trial` = original quiz, `oneoff` = `-long` ($4.99, hosted Checkout), `cent` = `-long-cent` ($4.99, on-page payment window). */
export type ClaudeCheckoutMode = 'trial' | 'oneoff' | 'cent'

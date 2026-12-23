import { useRef, type FormEvent, type KeyboardEvent } from 'react'

export function useImeForm(submit: () => void) {
  const composing = useRef(false)
  const ended = useRef(-Infinity)
  return {
    onCompositionStart: () => { composing.current = true },
    onCompositionEnd: () => {
      composing.current = false
      ended.current = performance.now()
    },
    onBlur: () => { composing.current = false },
    onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
      if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229 || performance.now() - ended.current < 40)) {
        event.preventDefault()
        ended.current = -Infinity
      }
    },
    onSubmit(event: FormEvent<HTMLFormElement>) {
      event.preventDefault()
      if (!composing.current && performance.now() - ended.current >= 40) submit()
    },
  }
}

export function useSearchForm(keyword: string, submit: (keyword: string) => void) {
  return useImeForm(() => {
    const trimmed = keyword.trim()
    if (trimmed) submit(trimmed)
  })
}

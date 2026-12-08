export type BlurState = 'off' | 'starting' | 'on'

export function blurToggleLabel(blur: BlurState): string {
  return blur === 'off' ? 'Blur background' : 'Turn off background blur'
}

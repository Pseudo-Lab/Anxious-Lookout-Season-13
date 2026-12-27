/** 제목은 한 줄이다. 줄바꿈은 앞뒤 공백과 함께 separator로 바꾼다. */
export const oneLine = (text: string, separator = " ") => text.replace(/\s*[\r\n]+\s*/g, separator);

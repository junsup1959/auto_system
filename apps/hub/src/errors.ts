// API가 거절과 고장을 구분한다. 이 둘의 message는 사용자에게 그대로 보여 주고, 다른 Error는 내부 오류다.

/** 업무, 실행, 단계, 승인, 메시지, 버전이 없다. */
export class NotFound extends Error {
  override name = 'NotFound'
}

/** 지금 상태에서는 할 수 없거나 받을 수 없는 요청이다. */
export class Refused extends Error {
  override name = 'Refused'
}

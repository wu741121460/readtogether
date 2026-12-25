export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T = any>(path: string, options: { method?: string; body?: any; formData?: FormData } = {}): Promise<T> {
  const init: RequestInit = {
    method: options.method || (options.body !== undefined || options.formData ? 'POST' : 'GET'),
    credentials: 'same-origin',
    headers: {},
  };
  if (options.formData) {
    init.body = options.formData;
  } else if (options.body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError('网络连接失败，请检查网络后重试', 0);
  }
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    // 兜底文案也写清「发生了什么 + 怎么办」，避免只看到「请求失败（502）」不知道如何处理
    const byStatus: Record<number, string> = {
      502: '片源站暂时不稳定（502），请等几秒后重试，或换一条线路',
      504: '片源站响应超时（504），请稍后重试，或换一条线路',
      500: '服务暂时出了点问题（500），请稍后重试',
    };
    throw new ApiError(data?.error || byStatus[res.status] || `请求失败（${res.status}），请稍后重试`, res.status, typeof data?.code === 'string' ? data.code : undefined);
  }
  return data as T;
}

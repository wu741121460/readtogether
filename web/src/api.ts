export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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
    throw new ApiError(data?.error || `请求失败（${res.status}）`, res.status);
  }
  return data as T;
}

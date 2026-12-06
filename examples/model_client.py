"""使用 Python 标准库提供模型工具。收到 HTTP 409 时必须停止当前模型计划。"""
import argparse
import json
import os
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


class ControlChanged(RuntimeError):
    pass


class Desktop:
    def __init__(self, base_url, token, session_id):
        self.base = base_url.rstrip('/') + '/api/sessions/' + session_id
        self.token = token
        self.generation = None

    def _request(self, suffix='', data=None):
        headers = {'Authorization': 'Bearer ' + self.token}
        if data is not None:
            headers['Content-Type'] = 'application/json'
        request = Request(self.base + suffix, headers=headers,
                          data=json.dumps(data).encode() if data is not None else None)
        try:
            return urlopen(request, timeout=30)
        except HTTPError as error:
            detail = error.read().decode()
            if error.code == 409:
                self.generation = None
                raise ControlChanged('Stop the plan and wait for a new human handoff: ' + detail) from error
            raise RuntimeError(detail) from error

    def begin(self):
        """仅在新获授权的模型计划开始时调用，自动重试时不得调用。"""
        with self._request() as response:
            state = json.load(response)
        if state['owner'] != 'model' or state['state'] != 'connected':
            raise ControlChanged('Wait for the human to hand over a connected desktop.')
        self.generation = state['generation']
        return state

    def screenshot(self):
        """返回 PNG 图像的字节数据，供调用方作为图片发送给模型。"""
        with self._request('/screenshot?format=png') as response:
            return response.read()

    def act(self, action):
        """使用 begin() 记录的控制权代次执行模型的工具调用。"""
        if self.generation is None:
            raise ControlChanged('Call begin() after a human handoff first.')
        with self._request('/actions', {'generation': self.generation, 'action': action}) as response:
            return json.load(response)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Read a shared desktop or submit one model tool action.')
    parser.add_argument('--url', default='http://127.0.0.1:3000')
    parser.add_argument('--session', required=True)
    parser.add_argument('--screenshot', help='Save a screenshot to this path')
    parser.add_argument('--action', help='One action as JSON; requires human handoff first')
    args = parser.parse_args()
    token = os.environ.get('MODEL_TOKEN')
    if not token:
        parser.error('Set MODEL_TOKEN in your environment; do not pass it in command-line arguments.')
    desktop = Desktop(args.url, token, args.session)
    if args.screenshot:
        Path(args.screenshot).write_bytes(desktop.screenshot())
        print('Screenshot saved.')
    if args.action:
        desktop.begin()
        print(json.dumps(desktop.act(json.loads(args.action))))

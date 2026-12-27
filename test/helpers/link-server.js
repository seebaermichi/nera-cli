import http from 'node:http'

/**
 * A local server for the external link check, so no test uses the internet:
 * `/<code>` answers with that HTTP status, whatever its query. `base` is its
 * address, `requests` the path of every request so far, `close()` ends it.
 */
export async function linkServer() {
    const requests = []
    const server = http.createServer((request, response) => {
        requests.push(request.url)
        response.writeHead(Number.parseInt(request.url.slice(1), 10)).end('x')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return {
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => {
            server.closeAllConnections()
            return new Promise((resolve) => server.close(resolve))
        },
    }
}

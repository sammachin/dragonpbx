const matcher = require('multimatch').default
const debug = require('debug')('dragonpbx:registrar');
const qs = require('qs');
const http = require('http');
const https = require('https');
const {fileRequest} = require('./callScriptFile');
const { chownSync } = require('fs');

function isFileURL(u) {
    return typeof u === 'string' &&
      u.startsWith('file:');
  }
  
async function httpRequest(logger, uri, req) {
  logger.info(`Fetching callScript from: ${uri}`);
  try {
    const body = {
      domain: req.locals.domain,
      from: req.locals.fromUri.user,
      to: req.locals.toUri.user,
      callId: req.locals.callId,
      sourceAddress: req.source_address,
      headers: req.headers,
      source: req.locals.trunk ? req.locals.trunk : 'client',
      refer: req.locals.refer ? true : false,
      count: req.locals.count,
      // Set for a REST update-leg fetch so the app can distinguish it from a
      // normal inbound call hook; absent for ordinary calls.
      ...(req.locals.trigger ? { trigger: req.locals.trigger } : {}),
      ...(req.locals.leg ? { leg: req.locals.leg } : {})
    };

    // Parse the URI to determine if it's HTTP or HTTPS
    const url = new URL(uri);
    const protocol = url.protocol === 'https:' ? https : http;
    
    return new Promise((resolve, reject) => {
      const requestOptions = {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        headers: {
          'Content-Type': 'application/json'
        },
        timeout: 3000  // Set timeout to 3000ms (3 seconds)
      };
      
      const request = protocol.request(requestOptions, (response) => {
        let data = '';
        
        response.on('data', (chunk) => {
          data += chunk;
        });
        
        response.on('end', () => {
          if (response.statusCode !== 200) {
            logger.info(`Non-200 status code: ${response.statusCode}`);
            reject(new Error(`HTTP status code: ${response.statusCode}`));
            return;
          }
          
          try {
            const json = JSON.parse(data);
            resolve(json);
          } catch (err) {
            reject(new Error(`Failed to parse JSON: ${err.message}`));
          }
        });
      });
      
      // Handle request timeout
      request.on('timeout', () => {
        logger.info('Request timed out after 3000ms');
        request.destroy();
        reject(new Error('Request timeout after 3000ms'));
      });
      
      // Handle request errors
      request.on('error', (err) => {
        logger.info(`Error from calling callHook callback: ${err}`);
        reject(err);
      });
      
      // Send the request body
      request.write(JSON.stringify(body));
      request.end();
    });
  } catch (err) {
    logger.info(`Error from calling callHook callback: ${err}`);
    return false;
  }
}


function generateSigHeader(payload, secret) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = computeSignature(payload, timestamp, secret);
  const scheme = 'v1';
  return {
    'Jambonz-Signature': `t=${timestamp},${scheme}=${signature}`
  };
}


const getCallHook = async(req, res, next) => {
  const {logger} = req.locals;
  let dialplan;
  if (req.locals.trunk){
    dialplan = req.locals.trunk.dialplan;
    logger.info(dialplan, 'Using trunk dialplan');
  } else{
    logger.info(`Fetching dialplan for client`);
    let key = `client:${req.locals.domain}:${req.locals.fromUri.user}`
    let dpjson = await req.locals.redisClient.hGet(key, 'dialplan');
    dialplan = JSON.parse(dpjson);
  }
  if (!dialplan){
    logger.error(`No dialplan found`)
    res.send(404)
  } else {
    logger.info(`Fetching callHook from: dialplan`);
    let callHook = false
    const dialed = req.locals.toUri.user || '' // may be absent, e.g. sip:domain or tel:
    // Prefer an exact, literal key match so dial codes containing glob-special
    // characters (e.g. *8, #1) are honoured. Only fall back to glob matching
    // when there's no exact key, which is what gives "*" its catch-all meaning.
    if (Object.prototype.hasOwnProperty.call(dialplan, dialed)) {
      callHook = dialplan[dialed]
    } else {
      // nocomment so a pattern beginning with # isn't treated as a glob comment.
      Object.keys(dialplan).forEach((i) => {
        if (matcher(dialed, [i], {nocomment: true}).length == 1){
          callHook =  dialplan[i]
        }
      })
    }
    if (callHook){
      if (typeof(callHook) == 'object') {
        req.locals.callHook = callHook.callHook
        req.locals.statusHook = callHook.statusHook || false      
      } else {
        req.locals.callHook = callHook
        req.locals.statusHook = false
      }
      logger.info(`Found callHook: ${req.locals.callHook}`);
      logger.info(`Found statusHook: ${req.locals.statusHook}`);
      next()
    } else{
      logger.error(`No callHook`)
      res.send(404)
    }
  }
  
}

const getCallScript = async(req, res, next) => {
  const {logger} = req.locals;
  try {
  if (isFileURL(req.locals.callHook)) {
    script = await fileRequest(
        logger,
        req.locals.callHook.slice(5),
        req
    );
  } else {
    script = await httpRequest(
        logger,
        req.locals.callHook,
        req
    );
  }
  if (script){
    req.locals.callScript = script
    logger.debug(script, `Got CallScript`)
    if (next){
      next()
    } else {
      return
    }
  } else {
    res.send(500)
  }
  } catch (error) {
    logger.error(error)
    logger.info(`Faild to fetch callScript, sending 480`)
    res.send(480)  
  }
}

module.exports = {getCallHook, getCallScript}


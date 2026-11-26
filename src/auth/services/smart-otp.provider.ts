import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export class SmartOtpProvider {
  constructor(private readonly config:ConfigService, private readonly transport: typeof fetch = fetch) {}
  private mobile(phone:string) {
    if(!/^\+91[6-9]\d{9}$/.test(phone)) throw new BadRequestException('Indian mobile number required');
    return phone.slice(3);
  }
  private async post(action:'send'|'verify', data:Record<string,unknown>) {
    const url='https://sms-otp.myprofunnels.co.in/dev/otp/'+action;
    const configured=this.config.get<string>(action==='send'?'MYPROFUNNELS_OTP_API_URL':'MYPROFUNNELS_OTP_VERIFY_URL');
    const key=this.config.get<string>('MYPROFUNNELS_SMS_API_KEY');
    if(configured!==url || !key || this.config.get('SMS_PROVIDER')!=='myprofunnels') throw new ServiceUnavailableException();
    let response:Response;
    try { response=await this.transport(url,{method:'POST',headers:{Authorization:key,'Content-Type':'application/json'},body:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(4000)}); }
    catch { throw new ServiceUnavailableException(); }
    if(action==='verify' && [400,404].includes(response.status)) throw new UnauthorizedException();
    if(response.status!==200) throw new ServiceUnavailableException();
    const result=await response.json().catch(()=>null);
    if(result?.return!==true || result.status_code!==200) throw new ServiceUnavailableException();
    return result;
  }
  async send(phone:string):Promise<string> {
    const id=this.config.get<string>('MYPROFUNNELS_OTP_ID');
    if(!id || this.config.get('MYPROFUNNELS_OTP_LENGTH')!=='6' || this.config.get('MYPROFUNNELS_OTP_EXPIRY')!=='5') throw new ServiceUnavailableException();
    const result=await this.post('send',{mobile:this.mobile(phone),otp_id:id,otp_expiry:5,otp_length:6});
    if(typeof result.request_id!=='string'|| !result.request_id.trim() || result.request_id.length>256) throw new ServiceUnavailableException();
    return result.request_id;
  }
  async verify(phone:string,otp:string) {
    if(!/^\d{6}$/.test(otp)) throw new UnauthorizedException();
    await this.post('verify',{mobile:this.mobile(phone),otp});
  }
}
